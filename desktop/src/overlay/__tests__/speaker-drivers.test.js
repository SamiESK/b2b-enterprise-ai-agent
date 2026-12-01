import { describe, it, expect, vi, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { createRequire } from 'node:module';
import { createRequire as __cr } from 'module';
const { ships, shipsPattern } = __cr(import.meta.url)('./fixtures/shipped.js');

// ── Speaker observation drivers (lib/speakerDrivers/) ────────────────────────
//
// The drivers poll the meeting app's UI once a second while a meeting is
// recorded so diarized "Speaker N" labels can be attached to real names. None
// of Zoom, Meet, Windows UIA or the macOS AX API exists where these tests run,
// so two kinds of test live here:
//
//   · behaviour, through the seams every driver exposes (a fake UIA helper, a
//     fake process runner, a fake AX probe) — the contract the wiring codes
//     against: never throws, never hangs, null when nothing is readable;
//   · source shape, for the parts that can only be verified by reading — the
//     C# helper's command registration and IAccessible2 declaration, the FFI
//     declarations in axCore.js (which speaker-ax-core.test.js also RUNS,
//     against a stand-in library with the same C functions).
//
// The Zoom drivers (zoomWin.js / zoomMac.js) are thin wrappers over the
// generic nativeWin.js / nativeMac.js since the Teams / Slack / Meet-on-Windows
// extension; the Zoom-named entry points below still exercise the generic
// code, and the per-app target table has its own tests in
// speaker-targets.test.js.

const D = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const require_ = createRequire(import.meta.url);
const read = (...p) => readFileSync(path.resolve(D, ...p), 'utf8');
const squeeze = (s) => String(s).replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/\s+/g, '');

const index = require_(path.join(D, 'lib/speakerDrivers/index.js'));
const zoomWin = require_(path.join(D, 'lib/speakerDrivers/zoomWin.js'));
const zoomMac = require_(path.join(D, 'lib/speakerDrivers/zoomMac.js'));
const targets = require_(path.join(D, 'lib/speakerDrivers/targets.js'));
const uiaHelper = require_(path.join(D, 'lib/uiaHelper.js'));
const { DEFAULT_MARKERS, deepMerge } = require_(path.join(D, 'lib/speakerMarkers.js'));

const tick = () => new Promise((r) => setImmediate(r));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const withMarkers = (patch) => deepMerge(DEFAULT_MARKERS, patch);

afterEach(() => vi.restoreAllMocks());

// ── QuickMindUIA.cs — the three commands exist and IA2 is declared right ─────
describe('QuickMindUIA.cs registers ax-dump / speakers / speakers-watch', () => {
  const SRC = read('native', 'uia', 'QuickMindUIA.cs');
  const S = squeeze(SRC);

  it('dispatches the three commands from Main', () => {
    expect(S).toContain('case"ax-dump":returnAxDump(args,o);');
    expect(S).toContain('case"speakers":returnSpeakers(args,o);');
    expect(S).toContain('case"speakers-watch":returnSpeakersWatch(args,o);');
  });

  it('documents them in the header command list', () => {
    expect(SRC).toMatch(/^\/\/ {3}ax-dump <target> \[maxNodes=1500\] \[maxDepth=12\]/m);
    expect(SRC).toMatch(/^\/\/ {3}speakers <target> \[speakingRegex\] \[mutedRegex\] \[class1,class2\]/m);
    expect(SRC).toMatch(/^\/\/ {3}speakers-watch <target> \[intervalMs=800\]/m);
  });

  it('walks the RAW view (Chromium marks marker divs as non-control elements)', () => {
    const fn = S.slice(S.indexOf('privatestaticList<AxNode>WalkUia('), S.indexOf('privatestaticList<AxNode>WalkIa2('));
    expect(fn).toContain('varwalker=TreeWalker.RawViewWalker;');
    expect(fn).toContain('walker.GetFirstChild(el,cr)');
    expect(fn).toContain('walker.GetNextSibling(child,cr)');
  });

  it('reads IAccessible2 attributes per node inside their own guard, through the same QueryService plumbing as ia2-selrect', () => {
    const walk = S.slice(S.indexOf('privatestaticList<AxNode>WalkIa2('), S.indexOf('privatestaticstringIa2Attributes('));
    expect(walk).toContain('try{attrs=Ia2Attributes(it.Acc);}catch{attrs=null;}');
    const fn = S.slice(S.indexOf('privatestaticstringIa2Attributes('), S.indexOf('privatestaticstringIa2AttrValue('));
    expect(fn).toContain('varsp=accasIServiceProviderCom;');
    expect(fn).toContain('sp.QueryService(refsvc,refiid,outp)');
    expect(fn).toContain('Marshal.GetObjectForIUnknown(p)');
    expect(fn).toContain('Marshal.Release(p)');
    expect(fn).toContain('varia2=objasIAccessible2Attrs;');
    expect(fn).toContain('if(ia2==null)returnnull;');
    expect(fn).toContain('catch{returnnull;}');
  });

  it('declares IAccessible2 with the exact vtable: dual, 21 IAccessible slots, 17 IA2 slots, then get_attributes', () => {
    const decl = SRC.slice(SRC.indexOf('internal interface IAccessible2Attrs'));
    const body = decl.slice(0, decl.indexOf('}') + 1);
    expect(SRC).toContain('[ComImport, Guid("E89F726E-C4F4-4C19-BB19-B647D7FA8478"), InterfaceType(ComInterfaceType.InterfaceIsDual)]\n    internal interface IAccessible2Attrs');
    const placeholders = body.match(/void _\w+\(\);/g) || [];
    expect(placeholders.length).toBe(21 + 17);
    // IAccessible in oleacc.idl order, then Accessible2.idl order.
    const names = placeholders.map((p) => p.replace(/void _(\w+)\(\);/, '$1'));
    expect(names.slice(0, 21)).toEqual([
      'accParent', 'accChildCount', 'accChild', 'accName', 'accValue', 'accDescription', 'accRole', 'accState',
      'accHelp', 'accHelpTopic', 'accKeyboardShortcut', 'accFocus', 'accSelection', 'accDefaultAction', 'accSelect',
      'accLocation', 'accNavigate', 'accHitTest', 'accDoDefaultAction', 'put_accName', 'put_accValue',
    ]);
    expect(names.slice(21)).toEqual([
      'nRelations', 'relation', 'relations', 'role', 'scrollTo', 'scrollToPoint', 'groupPosition', 'states',
      'extendedRole', 'localizedExtendedRole', 'nExtendedStates', 'extendedStates', 'localizedExtendedStates',
      'uniqueID', 'windowHandle', 'indexInParent', 'locale',
    ]);
    expect(body).toContain('[PreserveSig] int get_attributes([MarshalAs(UnmanagedType.BStr)] out string attributes);');
    expect(body.indexOf('get_attributes')).toBeGreaterThan(body.lastIndexOf('void _'));
    // The reference followed is named beside the declaration.
    expect(decl.length).toBeGreaterThan(0);
    expect(SRC).toContain('api/Accessible2.idl');
    expect(SRC).toContain('IID_IAccessible2 = E89F726E-C4F4-4C19-BB19-B647D7FA8478');
  });

  it('ax-dump writes the UIA line before the IA2 walk starts, so a class-read failure cannot lose the UIA half', () => {
    const fn = S.slice(S.indexOf('privatestaticintAxDump('), S.indexOf('privatestaticreadonlyHashSet<string>ControlKinds'));
    const uiaWrite = fn.indexOf('JSnapshot(sb,"uia"');
    const ia2Walk = fn.indexOf('WalkIa2(hwnd,maxNodes,maxDepth,6000,true,uia.Count,outp2)');
    expect(uiaWrite).toBeGreaterThan(-1);
    expect(ia2Walk).toBeGreaterThan(uiaWrite);
    expect(fn.slice(uiaWrite, ia2Walk)).toContain('o.Flush();');
  });

  it('speakers walks UIA unless classes are configured (IA2 only when it is needed)', () => {
    const fn = S.slice(S.indexOf('privatestaticstringSpeakerSample('), S.indexOf('privatestaticintSpeakers('));
    expect(fn).toContain('booluseIa2=op.Classes.Length>0;');
    expect(fn).toContain('if(useIa2||op.Speaking!=null)JStrArray(sb,speaking);elsesb.Append("null");');
  });

  it('speakers-watch runs until stdin closes and stops when stdout breaks', () => {
    const fn = S.slice(S.indexOf('privatestaticintSpeakersWatch('), S.indexOf('//──P/Invoke'));
    expect(fn).toContain('while(Console.In.ReadLine()!=null){}');
    expect(fn).toContain('_watchStop=true;');
    expect(fn).toContain('while(!_watchStop)');
    expect(fn).toContain('try{o.Write(line);o.Write("\\n");o.Flush();}catch{break;}');
    expect(S).toContain('privatestaticvolatilebool_watchStop;');
  });

  it('adds the two oleacc imports the MSAA walk needs, in the P/Invoke block', () => {
    expect(S).toContain('privatestaticexternintAccessibleChildren(Accessibility.IAccessiblepaccContainer,intiChildStart,intcChildren,[Out]object[]rgvarChildren,outintpcObtained);');
    expect(S).toContain('privatestaticexternuintGetRoleText(uintlRole,StringBuilderlpszRole,uintcchRoleMax);');
  });

  it('names windows by process, hwnd or title regex, largest match first', () => {
    const fn = S.slice(S.indexOf('privatestaticIntPtrFindTargetWindow('), S.indexOf('privatestaticstringShortControlType('));
    expect(fn).toContain('target.StartsWith("pid:"');
    expect(fn).toContain('Process.GetProcessById(pid).MainWindowHandle');
    expect(fn).toContain('AutomationElement.RootElement.FindAll(TreeScope.Children,Condition.TrueCondition)');
    expect(fn).toContain('if(hit&&area>bestArea)');
  });
});

// ── uiaHelper.js — spawnWatch added, run() untouched ─────────────────────────
describe('uiaHelper.spawnWatch', () => {
  const SRC = read('lib', 'uiaHelper.js');
  const S = squeeze(SRC);

  it('exports the new watch API alongside the unchanged run/available/exePath', () => {
    expect(typeof uiaHelper.spawnWatch).toBe('function');
    expect(typeof uiaHelper.createLineReader).toBe('function');
    expect(typeof uiaHelper.run).toBe('function');
    expect(typeof uiaHelper.available).toBe('function');
    expect(typeof uiaHelper.exePath).toBe('function');
    expect(S).toContain('module.exports={available,run,exePath,spawnWatch,createLineReader};');
    // run() is byte-for-byte the execFile path it always was.
    expect(S).toContain('execFile(exe,[command,...args],{timeout,windowsHide:true,maxBuffer},(err,stdout,stderr)=>{');
    expect(S).toContain('if(err)returnresolve(null);');
  });

  it('is null when the helper is unavailable (never throws)', () => {
    if (process.platform === 'win32') return;   // a dev box with the exe would really spawn it
    expect(uiaHelper.spawnWatch('speakers-watch', ['1'])).toBeNull();
  });

  it('reads lines across partial chunks, CRLF, non-JSON and a missing final newline', () => {
    const got = [];
    const reader = uiaHelper.createLineReader((parsed, raw) => got.push([parsed, raw]));
    reader.push('{"a":1}\r\n{"b":');
    reader.push('2}\n\n  \nnot json\n');
    reader.push('{"c":3}');
    expect(got.map(([p]) => p)).toEqual([{ a: 1 }, { b: 2 }, null]);
    reader.flush();
    expect(got.map(([p]) => p)).toEqual([{ a: 1 }, { b: 2 }, null, { c: 3 }]);
    expect(got[2][1]).toBe('not json');
  });

  it('survives an onLine handler that throws', () => {
    const reader = uiaHelper.createLineReader(() => { throw new Error('boom'); });
    expect(() => { reader.push('{"a":1}\n'); reader.flush(); }).not.toThrow();
  });

  it('stop() ends stdin first and kills only after the grace period', () => {
    const fn = S.slice(S.indexOf('functionspawnWatch('), S.indexOf('module.exports'));
    expect(fn).toContain('child.stdin.end();');
    expect(fn).toContain('killTimer=setTimeout(()=>{if(!exited){try{child.kill();}catch{}}},graceMs);');
    expect(fn).toContain("stdio:['pipe','pipe','pipe']");
  });
});

// ── index.js — selection and the fail-open wrapper ───────────────────────────
// Every detectMeetingApp() value now has a driver on both desktop platforms
// (the table is targets.js; speaker-targets.test.js pins its contents).
const SUPPORTED = [
  ['Zoom', 'win32', 'zoom_win'], ['Zoom', 'darwin', 'zoom_mac'],
  ['Microsoft Teams', 'win32', 'teams_win'], ['Microsoft Teams', 'darwin', 'teams_mac'],
  ['Slack Huddle', 'win32', 'slack_win'], ['Slack Huddle', 'darwin', 'slack_mac'],
  ['Google Meet', 'win32', 'meet_win'], ['Google Meet', 'darwin', 'meet_mac'],
];

describe('createSpeakerDriver selects by (app, platform)', () => {
  it('maps the supported combinations and nothing else', () => {
    for (const [app, platform, source] of SUPPORTED) expect(index.selectDriver(app, platform), `${app}/${platform}`).toBe(source);
    for (const [app, platform] of [
      ['Zoom', 'linux'], ['Google Meet', 'linux'], ['Microsoft Teams', 'linux'], ['Slack Huddle', 'linux'],
      ['Webex', 'win32'], ['Webex', 'darwin'], [null, 'win32'], ['', 'darwin'], [undefined, undefined],
    ]) {
      expect(index.selectDriver(app, platform), `${app}/${platform}`).toBeNull();
      expect(index.createSpeakerDriver({ app, platform }), `${app}/${platform}`).toBeNull();
    }
    expect(index.TARGETS).toBe(targets.TARGETS);
    expect(index.SOURCES).toEqual({
      zoom_win: 'zoom_win', zoom_mac: 'zoom_mac', teams_win: 'teams_win', teams_mac: 'teams_mac',
      slack_win: 'slack_win', slack_mac: 'slack_mac', meet_win: 'meet_win', meet_mac: 'meet_mac',
    });
  });

  it('builds wrapped drivers for the supported combinations without Electron, koffi or an exe', async () => {
    for (const [app, platform, source] of SUPPORTED) {
      const d = index.createSpeakerDriver({ app, platform, userDataDir: path.join(D, 'does-not-exist') });
      expect(d, source).not.toBeNull();
      expect(d.source).toBe(source);
      expect(typeof d.poll).toBe('function');
      expect(typeof d.dump).toBe('function');
      expect(typeof d.close).toBe('function');
      await d.close();
      expect(await d.poll()).toBeNull();   // closed
    }
  });
});

describe('the driver wrapper: never throws, never hangs, never stacks, honest about the indicator', () => {
  const { wrap } = index._internal;
  const quiet = () => vi.spyOn(console, 'warn').mockImplementation(() => {});

  it('a throwing poll/dump/close becomes null (one warning per kind)', async () => {
    const warn = quiet();
    const raw = { poll() { throw new Error('boom'); }, dump() { throw new Error('boom'); }, close() { throw new Error('boom'); } };
    const d = wrap(raw, 'zoom_win');
    expect(await d.poll()).toBeNull();
    expect(await d.poll()).toBeNull();
    expect(await d.dump()).toBeNull();
    await expect(d.close()).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(3);
  });

  it('a rejecting poll becomes null', async () => {
    quiet();
    const d = wrap({ poll: async () => { throw new Error('nope'); }, dump: async () => null, close: async () => {} }, 'zoom_mac');
    expect(await d.poll()).toBeNull();
  });

  it('a hanging poll is cut off by the timeout; a hanging dump too', async () => {
    quiet();
    const never = () => new Promise(() => {});
    const d = wrap({ poll: never, dump: never, close: async () => {} }, 'meet_mac', { pollTimeoutMs: 25, dumpTimeoutMs: 25 });
    const t0 = Date.now();
    expect(await d.poll()).toBeNull();
    expect(await d.dump()).toBeNull();
    expect(Date.now() - t0).toBeLessThan(1000);
  });

  it('a second poll while one is in flight is null immediately — probes never stack', async () => {
    const sample = { participants: [{ name: 'Priya' }], speaking: ['Priya'], muted: [] };
    let calls = 0;
    const d = wrap({ poll: () => { calls++; return sleep(40).then(() => sample); }, dump: async () => null, close: async () => {} }, 'zoom_win', { pollTimeoutMs: 500 });
    const first = d.poll();
    expect(await d.poll()).toBeNull();
    expect(calls).toBe(1);
    expect((await first).speaking).toEqual(['Priya']);
    // and once it settled, polling works again
    expect((await d.poll()).speaking).toEqual(['Priya']);
    expect(calls).toBe(2);
  });

  it('stamps the source and normalises the sample shape', async () => {
    const d = wrap({ poll: async () => ({ participants: [{ name: 'Priya', self: false }, { name: '' }, null, { name: 'Sami', self: true }], speaking: ['Priya', ''], muted: 'x', matched: { byClass: 1 } }), dump: async () => null, close: async () => {} }, 'zoom_win');
    expect(await d.poll()).toEqual({
      participants: [{ name: 'Priya' }, { name: 'Sami', self: true }],
      speaking: ['Priya'], muted: [], source: 'zoom_win', matched: { byClass: 1 },
    });
  });

  it("an empty speaking list is 'indicator_unavailable' until a marker has fired once, then it means silence", async () => {
    const answers = [
      { participants: [{ name: 'Priya' }], speaking: [], muted: [] },
      { participants: [{ name: 'Priya' }], speaking: ['Priya'], muted: [] },
      { participants: [{ name: 'Priya' }], speaking: [], muted: [] },
      { participants: [{ name: 'Priya' }], speaking: null, muted: [] },
    ];
    const d = wrap({ poll: async () => answers.shift(), dump: async () => null, close: async () => {} }, 'zoom_mac');
    const a = await d.poll();
    expect(a.speaking).toBeNull();
    expect(a.reason).toBe('indicator_unavailable');
    expect((await d.poll()).speaking).toEqual(['Priya']);
    const c = await d.poll();
    expect(c.speaking).toEqual([]);
    expect(c.reason).toBeUndefined();
    const dd = await d.poll();
    expect(dd.speaking).toBeNull();
    expect(dd.reason).toBe('indicator_unavailable');
  });

  it('a null or non-object sample stays null', async () => {
    const answers = [null, undefined, 'x', 7];
    const d = wrap({ poll: async () => answers.shift(), dump: async () => 'not an object', close: async () => {} }, 'meet_mac');
    for (let i = 0; i < 4; i++) expect(await d.poll()).toBeNull();
    expect(await d.dump()).toBeNull();
  });

  it('close() is idempotent and a closed driver answers null', async () => {
    let closes = 0;
    const d = wrap({ poll: async () => ({ participants: [], speaking: null, muted: [] }), dump: async () => ({ ok: 1 }), close: async () => { closes++; } }, 'zoom_win');
    await d.close();
    await d.close();
    expect(closes).toBe(1);
    expect(await d.poll()).toBeNull();
    expect(await d.dump()).toBeNull();
  });
});

// ── zoomWin.js — process-gated targeting, watch stream, one-shot fallback ────
describe('zoomWin.findZoomWindow gates on the Zoom PROCESS, not the title alone', () => {
  const cfg = DEFAULT_MARKERS.zoom.win;
  const win = (o) => ({ hwnd: '1', exePath: 'C:\\Users\\me\\AppData\\Roaming\\Zoom\\bin\\Zoom.exe', title: 'Zoom Meeting', width: 800, height: 600, ...o });

  it("a browser tab titled 'Zoom Meeting' is not a target", () => {
    expect(zoomWin.findZoomWindow(cfg, [win({ exePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe' })])).toBeNull();
  });
  it('the idle Zoom window is not a target either', () => {
    expect(zoomWin.findZoomWindow(cfg, [win({ title: 'Zoom Workplace' }), win({ title: 'Zoom' })])).toBeNull();
  });
  it('picks the largest in-call Zoom.exe window', () => {
    const hit = zoomWin.findZoomWindow(cfg, [
      win({ hwnd: '10', title: 'Zoom Meeting', width: 300, height: 200 }),
      win({ hwnd: '11', title: 'Zoom Webinar', width: 1600, height: 900 }),
      win({ hwnd: '12', title: 'Zoom Meeting', exePath: 'D:\\apps\\zoom.EXE', width: 800, height: 600 }),
    ]);
    expect(hit.hwnd).toBe('11');
    expect(hit.title).toBe('Zoom Webinar');
  });
  it('respects an overridden title regex', () => {
    expect(zoomWin.findZoomWindow({ windowTitleRegex: 'stand-?up' }, [win({ title: 'Standup room' })]).hwnd).toBe('1');
  });
  it('ZOOM_EXE is the zoom_win target image rule: the exe BASENAME, whole, case-insensitive', () => {
    // Was a full-path regex (/[\\/]zoom\.exe$/); the target table matches the
    // basename instead, so the same rule serves `pid:`-less window lists on
    // every app. Same verdicts as before through exeMatches.
    expect(zoomWin.ZOOM_EXE).toBe(targets.TARGETS.zoom_win.exe);
    const ok = (p) => targets.exeMatches(targets.TARGETS.zoom_win, p);
    expect(ok('C:\\x\\Zoom.exe')).toBe(true);
    expect(ok('/Applications/zoom.exe')).toBe(true);
    expect(ok('C:\\x\\notzoom.exe')).toBe(false);
    expect(ok('C:\\x\\Zoom.exe.bak')).toBe(false);
    expect(ok('')).toBe(false);
  });
});

describe('zoomWin driver behaviour through a fake helper', () => {
  function fakeHelper({ available = true, spawn = true } = {}) {
    const state = { spawns: [], runs: [], handles: [] };
    return {
      state,
      available: () => available,
      spawnWatch(command, args, { onLine, onExit }) {
        state.spawns.push({ command, args });
        if (!spawn) return null;
        const h = { alive: true, onLine, onExit, stopped: false, stop() { this.stopped = true; this.alive = false; } };
        state.handles.push(h);
        return { stop: () => h.stop(), alive: () => h.alive, pid: 1 };
      },
      run(command, args) { state.runs.push({ command, args }); return Promise.resolve(state.runResult == null ? null : state.runResult); },
    };
  }
  const zoomWindow = { hwnd: '4242', title: 'Zoom Meeting', exePath: 'C:\\Zoom\\bin\\Zoom.exe' };
  const LINE = { t: 1, walk: 'ia2', nodes: 50, partial: false, participants: [{ name: 'Priya Patel', via: 'list' }], speaking: ['Sami Eskirjeh (Host, me)'], muted: [], matched: { byClass: 1, byRegex: 0, unnamed: 0 } };

  it('is null without the helper, and null without a Zoom window — and spawns nothing', async () => {
    const off = fakeHelper({ available: false });
    const d1 = zoomWin.createZoomWinDriver(DEFAULT_MARKERS, { helper: off, findWindow: () => zoomWindow });
    expect(await d1.poll()).toBeNull();
    expect(await d1.dump()).toBeNull();
    const on = fakeHelper();
    const d2 = zoomWin.createZoomWinDriver(DEFAULT_MARKERS, { helper: on, findWindow: () => null });
    expect(await d2.poll()).toBeNull();
    expect(on.state.spawns.length).toBe(0);
    expect(on.state.runs.length).toBe(0);
  });

  it('spawns ONE speakers-watch for the window hwnd with the marker arguments, then serves its lines', async () => {
    const helper = fakeHelper();
    const m = withMarkers({ zoom: { win: { speakingClasses: ['kssMZb', 'abc'], speakingNameRegex: '^(.+?) is speaking$' } } });
    const d = zoomWin.createZoomWinDriver(m, { helper, findWindow: () => zoomWindow });
    expect(await d.poll()).toBeNull();          // spawned, nothing arrived yet
    expect(helper.state.spawns.length).toBe(1);
    const { command, args } = helper.state.spawns[0];
    expect(command).toBe('speakers-watch');
    expect(args[0]).toBe('4242');
    expect(args[1]).toBe('800');
    expect(args.slice(2)).toEqual(['^(.+?) is speaking$', '-', 'kssMZb,abc', '-', '1500', '12', '600', 'ListItem']);
    helper.state.handles[0].onLine(LINE, JSON.stringify(LINE));
    const s = await d.poll();
    expect(s.speaking).toEqual(['Sami Eskirjeh']);
    expect(s.participants).toEqual([{ name: 'Priya Patel', self: false }, { name: 'Sami Eskirjeh', self: true }]);
    expect(await d.poll()).toBe(s);            // fresh enough: same sample, no second spawn
    expect(helper.state.spawns.length).toBe(1);
    expect(helper.state.runs.length).toBe(0);
    await d.close();
    expect(helper.state.handles[0].stopped).toBe(true);
  });

  it('an error line from the watch is not a sample', async () => {
    const helper = fakeHelper();
    const d = zoomWin.createZoomWinDriver(DEFAULT_MARKERS, { helper, findWindow: () => zoomWindow });
    await d.poll();
    helper.state.handles[0].onLine({ t: 5, error: 'no-window' }, '');
    expect(await d.poll()).toBeNull();
  });

  it('falls back to the one-shot speakers command when the watch cannot be spawned', async () => {
    const helper = fakeHelper({ spawn: false });
    helper.state.runResult = JSON.stringify(LINE);
    const d = zoomWin.createZoomWinDriver(DEFAULT_MARKERS, { helper, findWindow: () => zoomWindow });
    const s = await d.poll();
    expect(s.speaking).toEqual(['Sami Eskirjeh']);
    expect(helper.state.runs[0].command).toBe('speakers');
    expect(helper.state.runs[0].args[0]).toBe('4242');
    helper.state.runResult = 'not json';
    expect(await d.poll()).toBeNull();
  });

  it('drops class markers (IA2) after the helper dies twice with them configured, and keeps going on UIA', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const helper = fakeHelper();
    const m = withMarkers({ zoom: { win: { speakingClasses: ['kssMZb'] } } });
    const d = zoomWin.createZoomWinDriver(m, { helper, findWindow: () => zoomWindow });
    await d.poll();
    expect(helper.state.spawns[0].args[4]).toBe('kssMZb');
    helper.state.handles[0].onExit({ code: 1, signal: null, stopped: false });
    await d.poll();
    expect(helper.state.spawns.length).toBe(2);
    expect(helper.state.spawns[1].args[4]).toBe('kssMZb');
    helper.state.handles[1].onExit({ code: -1073741819, signal: null, stopped: false });
    await d.poll();
    expect(helper.state.spawns.length).toBe(3);
    expect(helper.state.spawns[2].args[4]).toBe('-');
    expect(d._state().ia2Disabled).toBe(true);
  });

  it('stays on one-shots after the spawn budget is spent', async () => {
    const helper = fakeHelper();
    helper.state.runResult = JSON.stringify(LINE);
    const d = zoomWin.createZoomWinDriver(DEFAULT_MARKERS, { helper, findWindow: () => zoomWindow });
    // Each poll may also spawn a background `ax-dump` for the speaking-indicator
    // discovery (no class configured); the budget under test is the WATCH's.
    const watchHandle = () => {
      for (let i = helper.state.spawns.length - 1; i >= 0; i--) if (helper.state.spawns[i].command === 'speakers-watch') return helper.state.handles[i];
      return null;
    };
    for (let i = 0; i < 6; i++) {
      await d.poll();
      const h = watchHandle();
      if (h && h.alive) h.onExit({ code: 0, signal: null, stopped: false });
    }
    expect(helper.state.spawns.filter((sp) => sp.command === 'speakers-watch').length).toBe(4);
    expect(helper.state.spawns.filter((sp) => sp.command === 'ax-dump').length).toBeGreaterThanOrEqual(1);   // discovery ran, in the background
    expect(helper.state.runs.length).toBeGreaterThan(0);
  });

  it('dump() merges the UIA and IA2 lines of ax-dump and parses them', async () => {
    const helper = fakeHelper();
    const d = zoomWin.createZoomWinDriver(withMarkers({ zoom: { win: { speakingClasses: ['kssMZb'] } } }), { helper, findWindow: () => zoomWindow });
    const p = d.dump();
    await tick();
    const h = helper.state.handles[0];
    expect(helper.state.spawns[0].command).toBe('ax-dump');
    expect(helper.state.spawns[0].args).toEqual(['4242', '1500', '12']);
    h.onLine({ kind: 'uia', hwnd: 4242, title: 'Zoom Meeting', partial: false, base: 0, count: 2, nodes: [
      { src: 'uia', name: 'Zoom Meeting', controlType: 'Window', depth: 0, parent: -1 },
      { src: 'uia', name: 'Priya Patel', controlType: 'ListItem', depth: 1, parent: 0 },
    ] }, '');
    h.onLine({ kind: 'ia2', hwnd: 4242, title: 'Zoom Meeting', partial: true, base: 2, count: 2, nodes: [
      { src: 'ia2', name: '', controlType: 'grouping', ia2Class: 'tile kssMZb', depth: 0, parent: -1 },
      { src: 'ia2', name: 'Sami Eskirjeh (me)', controlType: 'text', depth: 1, parent: 2 },
    ] }, '');
    h.onExit({ code: 0, signal: null, stopped: false });
    const dump = await p;
    expect(dump.counts).toEqual({ uia: 2, ia2: 2 });
    expect(dump.ia2Available).toBe(true);
    expect(dump.partial).toBe(true);
    expect(dump.nodes.length).toBe(4);
    expect(dump.sample.speaking).toEqual(['Sami Eskirjeh']);
    expect(dump.sample.participants.map((x) => x.name)).toEqual(['Priya Patel', 'Sami Eskirjeh']);
  });

  it('dump() is null when the helper printed nothing', async () => {
    const helper = fakeHelper();
    const d = zoomWin.createZoomWinDriver(DEFAULT_MARKERS, { helper, findWindow: () => zoomWindow });
    const p = d.dump();
    await tick();
    helper.state.handles[0].onExit({ code: 1, signal: null, stopped: false });
    expect(await p).toBeNull();
  });

  it('speakerArgs uses "-" for unset markers so positions never shift', () => {
    expect(zoomWin.speakerArgs({})).toEqual(['-', '-', '-', '-', '1500', '12', '600', '-']);
    expect(zoomWin.speakerArgs({ speakingClasses: ['a'], participantControlTypes: ['ListItem', 'DataItem'] }, { classes: false })[2]).toBe('-');
    expect(zoomWin.speakerArgs({ speakingClasses: ['a'], participantControlTypes: ['ListItem', 'DataItem'] })[7]).toBe('ListItem,DataItem');
  });
});

// ── axCore.js — the FFI discipline of macSelection.js; nativeMac.js — the trust gate ─
// (The walk lived in zoomMac.js, then in the generic nativeMac.js; it is now
// axCore.js, run on its own worker thread through axHost.js. nativeMac.js finds
// the process and keeps the status; zoomMac.js only re-exports.)
describe('axCore.js follows macSelection.js to the letter', () => {
  const A = squeeze(read('lib', 'speakerDrivers', 'axCore.js'));
  const N = squeeze(read('lib', 'speakerDrivers', 'nativeMac.js'));
  const M = squeeze(read('lib', 'macSelection.js'));

  it('zoomMac.js is a thin wrapper over nativeMac.js, and neither touches koffi', () => {
    const Z = squeeze(read('lib', 'speakerDrivers', 'zoomMac.js'));
    expect(Z).toContain("constnativeMac=require('./nativeMac');");
    expect(Z).toContain('returnnativeMac.createNativeMacDriver(TARGET,markers,deps);');
    expect(Z).not.toContain('koffi');
    expect(N).not.toContain('koffi');
    expect(zoomMac.noteLaunchOutcome).toBe(require_(path.join(D, 'lib/speakerDrivers/nativeMac.js')).noteLaunchOutcome);
    expect(zoomMac.TARGET).toBe(targets.TARGETS.zoom_mac);
  });

  it('gates every read on the Accessibility grant (untrusted ⇒ null, never a probe)', () => {
    expect(N).toContain("if(!trusted()){setStatus({state:'blocked',why:'accessibility'});returnnull;}");
    expect(N).toContain("require('electron').systemPreferences.isTrustedAccessibilityClient(false)");
    expect(A).toContain("_AXIsProcessTrusted=ax.func('AXIsProcessTrusted','bool',[])");
    expect(A).toContain('try{return!!_AXIsProcessTrusted();}catch{returnfalse;}');
  });

  it('loads koffi and CoreFoundation exactly like macSelection.js', () => {
    // The framework paths are constants (a test can point both at a stand-in).
    expect(A).toContain("ax:'/System/Library/Frameworks/ApplicationServices.framework/ApplicationServices'");
    expect(A).toContain("cf:'/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation'");
    expect(M).toContain("_koffi.load('/System/Library/Frameworks/ApplicationServices.framework/ApplicationServices')");
    for (const line of [
      "_OutRef=_koffi.out(_koffi.pointer('void*'));",
      "_AXUIElementCopyAttributeValue=ax.func('AXUIElementCopyAttributeValue','int',['void*','void*',_OutRef]);",
      "_CFStringCreateWithCString=cf.func('CFStringCreateWithCString','void*',['void*','str','uint32']);",
      "_CFStringGetLength=cf.func('CFStringGetLength','long',['void*']);",
      "_CFStringGetCString=cf.func('CFStringGetCString','bool',['void*','void*','long','uint32']);",
      "_CFRelease=cf.func('CFRelease','void',['void*']);",
      'constout=[null];',
      'returnout[0]||null;',
    ]) {
      expect(A, line).toContain(line);
      expect(M, `macSelection has ${line}`).toContain(line);
    }
    expect(A).toContain("if(_cfg.platform!=='darwin')returnfalse;");
  });

  it('declares the additional AX/CF functions with the right C shapes', () => {
    expect(A).toContain("_AXUIElementCreateApplication=ax.func('AXUIElementCreateApplication','void*',['int']);");
    expect(A).toContain("_AXUIElementCopyMultipleAttributeValues=ax.func('AXUIElementCopyMultipleAttributeValues','int',['void*','void*','uint32',_OutRef]);");
    expect(A).toContain("_AXUIElementSetMessagingTimeout=ax.func('AXUIElementSetMessagingTimeout','int',['void*','float']);");
    expect(A).toContain("_CFGetTypeID=cf.func('CFGetTypeID','ulong',['void*']);");
    expect(A).toContain("_CFStringGetTypeID=cf.func('CFStringGetTypeID','ulong',[]);");
    expect(A).toContain("_CFArrayGetTypeID=cf.func('CFArrayGetTypeID','ulong',[]);");
    expect(A).toContain("_CFArrayGetCount=cf.func('CFArrayGetCount','long',['void*']);");
    expect(A).toContain("_CFArrayGetValueAtIndex=cf.func('CFArrayGetValueAtIndex','void*',['void*','long']);");
    expect(A).toContain("_CFArrayCreate=cf.func('CFArrayCreate','void*',['void*',_koffi.pointer('void*'),'long','void*']);");
    expect(A).toContain("_CFURLGetTypeID=cf.func('CFURLGetTypeID','ulong',[]);");
    expect(A).toContain("_CFURLGetString=cf.func('CFURLGetString','void*',['void*']);");
  });

  it('never narrows a pointer to a JS number', () => {
    expect(A).not.toMatch(/'intptr'/);
    expect(A).not.toContain('Buffer.alloc(8)');
  });

  it('type-checks every CF value before reading it as a string, an array or a URL', () => {
    expect(A).toContain('return_typeIs(ref,_stringTypeId)?_cfToString(ref):\'\';');
    expect(A).toContain('if(!ref||!_typeIs(ref,_arrayTypeId))return[];');
    expect(A).toContain('if(_typeIs(ref,_urlTypeId)){');
    expect(A).toContain('kids:kids&&_typeIs(kids,_arrayTypeId)?kids:null');
    expect(A).toContain('kids:kidsRef&&_typeIs(kidsRef,_arrayTypeId)?kidsRef:null');
  });

  it('keeps every copied array alive until the walk ends, then releases them all; borrowed children are never released', () => {
    const walk = A.slice(A.indexOf('function_walk('), A.indexOf('function_withApp('));
    expect(walk).toContain('const{node,kids}=_readNode(el,full,owned,batch);'.replace(/ /g, ''));
    expect(walk).toContain('finally{for(leti=owned.length-1;i>=0;i--)_release(owned[i]);}');
    expect(walk).not.toContain('_release(child)');
    expect(walk).not.toContain('_release(el)');
    const readNode = A.slice(A.indexOf('function_readNode('), A.indexOf('function_newBatch('));
    expect(readNode).toContain('if(vals)owned.push(vals);');
    expect(readNode).toContain('if(kidsRef)owned.push(kidsRef);');
  });

  it('has its own crash fuse, packaged-only, with the same settle logic', () => {
    expect(A).toContain("constFUSE_FILE='mac-ax-speakers.fuse';");
    expect(A).toContain('constFUSE_SETTLE_PROBES=8;');
    expect(A).toContain('if(!_isPackaged())returnfalse;');
    expect(A).toContain('if(raw!==ver){_clearFuse();returnfalse;}');
    expect(A).toContain('if(!_armed&&_returned<FUSE_SETTLE_PROBES){_armFuse();_armed=true;}');
    expect(A).toContain('if(_armed&&++_returned>=FUSE_SETTLE_PROBES){_clearFuse();_armed=false;}');
    expect(A).toContain('functionnoteLaunchOutcome(outcome){');
    expect(A).toContain('if(outcome&&outcome.prevClean===true){_clearFuse();_dead=false;}');
    // The thread cannot ask Electron: the main side hands it the fuse's place.
    expect(N).toContain("core.configure(require('./axHost').electronCoreConfig());");
  });

  it('main.js hands the launch verdict to its fuse, next to macSelection\'s — or a tripped fuse could never clear within a build', () => {
    // The marker is armed before the first walk and cleared only after eight
    // return in ONE run; a quit during a first meeting's opening seconds leaves
    // it on disk and, unconsulted, that reads as "the walk crashed" forever.
    // main.js requires nativeMac directly — it hands the verdict to the fuse.
    const main = squeeze(read('main.js'));
    const selAt = main.indexOf("require('./lib/macSelection').noteLaunchOutcome(outcome);");
    const zoomAt = main.indexOf("require('./lib/speakerDrivers/nativeMac').noteLaunchOutcome(outcome);");
    expect(main).not.toContain("require('./lib/speakerDrivers/zoomMac')");
    expect(selAt).toBeGreaterThan(-1);
    expect(zoomAt).toBeGreaterThan(selAt);
    expect(main.slice(zoomAt - 4, zoomAt), 'guarded like the others').toBe('try{');
    // The verdict it consumes is the one crashLog produced for the others.
    const decl = 'constoutcome=checkAndArmSessionStamp();';
    const declAt = main.indexOf(decl);
    expect(declAt).toBeGreaterThan(-1);
    expect(declAt).toBeLessThan(zoomAt);
    expect(main.slice(declAt + decl.length, zoomAt)).not.toContain('outcome=');
    expect(typeof zoomMac.noteLaunchOutcome).toBe('function');
    expect(() => zoomMac.noteLaunchOutcome({ prevClean: true })).not.toThrow();   // no electron here: a no-op, never a throw
  });

  it('finds an app\'s process with pgrep -x, trying each of its names in order; a browser\'s in one pgrep', () => {
    expect(N).toContain("exec('pgrep',['-x',name],{timeout:1500}");
    expect(N).toContain('for(constnameofprocessNames){constpids=await_pgrepExact(name,exec);if(pids.length){found={pid:pids[0],name};break;}}');
    expect(N).toContain("exec('pgrep',['-l','-x',pattern],{timeout:1500}");
  });

  it('walks on its own thread of the main process, never on the main thread', () => {
    expect(N).toContain("require('./axHost').appHost().probe(pid,c,opts,source)");
    const H = squeeze(read('lib', 'speakerDrivers', 'axHost.js'));
    expect(H).toContain("const{Worker}=require('worker_threads');");
    expect(H).toContain('returnnewWorker(file,{workerData:data});');
    expect(H).toContain("workerPath:pathMod.join(__dirname,'axWorker.js')");
    const W = squeeze(read('lib', 'speakerDrivers', 'axWorker.js'));
    expect(W).toContain("constcore=require('./axCore');");
    expect(W).toContain('core.configure(workerData||{});');
  });
});

describe('zoomMac driver behaviour through fakes', () => {
  function fakeExec({ pids = '4242\n', osascript = 'OK' } = {}) {
    const calls = [];
    const exec = (cmd, args, opts, cb) => {
      calls.push({ cmd, args });
      setImmediate(() => {
        if (cmd === 'pgrep') return cb(pids ? null : new Error('exit 1'), pids);
        cb(null, osascript);
      });
    };
    exec.calls = calls;
    return exec;
  }
  const NODES = [
    { role: 'AXWindow', title: 'Zoom Meeting', description: '', value: '', domClasses: [], depth: 0, parent: -1 },
    { role: 'AXGroup', title: '', description: '', value: '', domClasses: ['kssMZb'], depth: 1, parent: 0 },
    { role: 'AXStaticText', title: '', description: '', value: 'Sami Eskirjeh (me)', domClasses: [], depth: 2, parent: 1 },
    { role: 'AXRow', title: 'Priya Patel', description: '', value: '', domClasses: [], depth: 1, parent: 0 },
  ];

  it('untrusted ⇒ null, and the AX probe is never reached; the status says why', async () => {
    const probe = vi.fn();
    const d = zoomMac.createZoomMacDriver(DEFAULT_MARKERS, { exec: fakeExec(), trusted: () => false, probe });
    expect(await d.poll()).toBeNull();
    expect(await d.dump()).toBeNull();
    expect(probe).not.toHaveBeenCalled();
    expect(d.status()).toMatchObject({ state: 'blocked', why: 'accessibility', app: 'Zoom' });
  });

  it('trusted + a zoom.us pid ⇒ the walk is parsed into a sample; AXManualAccessibility is requested once', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const exec = fakeExec();
    const probe = vi.fn(() => ({ nodes: NODES, partial: false }));
    const m = withMarkers({ zoom: { mac: { speakingClasses: ['kssMZb'] } } });
    const d = zoomMac.createZoomMacDriver(m, { exec, trusted: () => true, probe });
    const s = await d.poll();
    expect(s.speaking).toEqual(['Sami Eskirjeh']);
    expect(s.participants).toEqual([{ name: 'Sami Eskirjeh', self: true }, { name: 'Priya Patel', self: false }]);
    expect(probe).toHaveBeenCalledWith(4242, m.zoom.mac, { full: false, sample: true });
    expect(d.status()).toMatchObject({ state: 'reading', where: 'zoom.us' });
    await d.poll();
    const osa = exec.calls.filter((c) => c.cmd === '/usr/bin/osascript');
    expect(osa.length).toBe(1);
    expect(osa[0].args[3]).toContain('AXUIElementCreateApplication(4242)');
    expect(osa[0].args[3]).toContain("'AXManualAccessibility'");
    const dump = await d.dump();
    expect(dump.source).toBe('zoom_mac');
    expect(dump.pid).toBe(4242);
    expect(dump.nodes).toBe(NODES);
    expect(probe).toHaveBeenLastCalledWith(4242, m.zoom.mac, { full: true, sample: true });
  });

  it('a sample read on the walker thread is taken as it is', async () => {
    const sample = { participants: [{ name: 'Dana Ruiz' }], speaking: null, muted: [], matched: { byClass: 0, byRegex: 0, unnamed: 0 }, tiles: [] };
    const d = zoomMac.createZoomMacDriver(withMarkers({ zoom: { mac: { enableManualAccessibility: false } } }),
      { exec: fakeExec(), trusted: () => true, probe: async () => ({ found: true, kind: 'window', nodeCount: 12, sample }) });
    expect(await d.poll()).toBe(sample);
    expect(d.status()).toMatchObject({ state: 'reading', nodes: 12 });
  });

  it('no zoom.us process ⇒ null, and pgrep is not hammered every tick', async () => {
    const exec = fakeExec({ pids: '' });
    const d = zoomMac.createZoomMacDriver(DEFAULT_MARKERS, { exec, trusted: () => true, probe: () => ({ nodes: NODES, partial: false }) });
    expect(await d.poll()).toBeNull();
    expect(await d.poll()).toBeNull();
    expect(exec.calls.filter((c) => c.cmd === 'pgrep').length).toBe(1);
    expect(d.status()).toMatchObject({ state: 'looking', why: 'not-running' });
  });

  it('a walk that reads nothing looks the app up again on the next tick', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const exec = fakeExec();
    const d = zoomMac.createZoomMacDriver(withMarkers({ zoom: { mac: { enableManualAccessibility: false } } }),
      { exec, trusted: () => true, probe: () => null });
    expect(await d.poll()).toBeNull();
    expect(await d.poll()).toBeNull();
    expect(exec.calls.filter((c) => c.cmd === 'pgrep').length).toBe(2);   // not held for PID_RECHECK_MS
    expect(d.status()).toMatchObject({ state: 'looking', why: 'unreadable' });
  });

  it('a manual-accessibility script with a bogus pid is never built', async () => {
    expect(await zoomMac._internal._enableManualAccessibility('4242; rm -rf /')).toBe(false);
    expect(await zoomMac._internal._enableManualAccessibility(-1)).toBe(false);
  });
});

// ── Google Meet on the Mac: a browser target, read like an app ───────────────
describe('Meet on the Mac: every running browser is looked at, the call is the one read', () => {
  const nativeMac = require_(path.join(D, 'lib/speakerDrivers/nativeMac.js'));
  const T = targets.TARGETS.meet_mac;
  const SAMPLE = { participants: [{ name: 'Dana Ruiz' }], speaking: null, muted: [], matched: { byClass: 0, byRegex: 0, unnamed: 0 }, tiles: [] };
  function fakeExec(running) {
    const calls = [];
    const exec = (cmd, args, opts, cb) => {
      calls.push({ cmd, args });
      setImmediate(() => {
        if (cmd === 'pgrep') {
          const re = new RegExp(`^(?:${args[2]})$`);
          const lines = Object.entries(running).filter(([n]) => re.test(n)).map(([n, pid]) => `${pid} ${n}`);
          return cb(lines.length ? null : new Error('exit 1'), lines.join('\n') + '\n');
        }
        cb(null, 'OK');
      });
    };
    exec.calls = calls;
    return exec;
  }

  it('one pgrep for every browser; Safari has the call while Chrome is open too', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const exec = fakeExec({ 'Google Chrome': 100, Safari: 200, 'Google Chrome Helper': 101 });
    const probe = vi.fn((pid) => (pid === 200 ? { found: true, kind: 'page', title: 'Work', nodeCount: 30, sample: SAMPLE } : { found: false, why: 'no-call', windows: 2 }));
    const d = nativeMac.createNativeMacDriver(T, DEFAULT_MARKERS, { exec, trusted: () => true, probe });
    expect(await d.poll()).toBe(SAMPLE);
    const pg = exec.calls.filter((c) => c.cmd === 'pgrep');
    expect(pg.length).toBe(1);
    expect(pg[0].args.slice(0, 2)).toEqual(['-l', '-x']);
    expect(d.status()).toMatchObject({ state: 'reading', where: 'Safari', kind: 'page' });
    // The browser that had the call is asked first next time.
    probe.mockClear();
    await d.poll();
    expect(probe.mock.calls[0][0]).toBe(200);
  });

  it('a browser without the call never has its accessibility switched on', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const exec = fakeExec({ 'Google Chrome': 100 });
    const d = nativeMac.createNativeMacDriver(T, DEFAULT_MARKERS, { exec, trusted: () => true, probe: () => ({ found: false, why: 'no-call', windows: 1 }) });
    expect(await d.poll()).toBeNull();
    expect(exec.calls.filter((c) => c.cmd === '/usr/bin/osascript').length).toBe(0);
    expect(d.status()).toMatchObject({ state: 'looking', why: 'no-call', where: 'Google Chrome' });
  });

  it('the call in a tab behind another one: Chromium is asked to join, and the status says which tab', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const exec = fakeExec({ 'Google Chrome': 100 });
    const d = nativeMac.createNativeMacDriver(T, DEFAULT_MARKERS, { exec, trusted: () => true, probe: () => ({ found: false, why: 'tab-hidden', windows: 1, tab: 'Meet - abc-defg-hij' }) });
    expect(await d.poll()).toBeNull();
    expect(exec.calls.filter((c) => c.cmd === '/usr/bin/osascript').length).toBe(1);
    expect(d.status()).toMatchObject({ state: 'looking', why: 'tab-hidden', where: 'Google Chrome', tab: 'Meet - abc-defg-hij' });
    await d.poll();
    expect(exec.calls.filter((c) => c.cmd === '/usr/bin/osascript').length).toBe(1);   // once per process
  });

  it('the call\'s window found before its page joined: switched on, then read again at once', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const exec = fakeExec({ 'Google Chrome': 100 });
    let n = 0;
    const probe = vi.fn(() => (++n === 1 ? { found: true, kind: 'window', title: 'Meet - abc-defg-hij', nodeCount: 5, sample: { ...SAMPLE, participants: [] } } : { found: true, kind: 'page', nodeCount: 30, sample: SAMPLE }));
    const d = nativeMac.createNativeMacDriver(T, DEFAULT_MARKERS, { exec, trusted: () => true, probe });
    expect(await d.poll()).toBe(SAMPLE);
    expect(probe).toHaveBeenCalledTimes(2);
    expect(exec.calls.filter((c) => c.cmd === '/usr/bin/osascript').length).toBe(1);
  });

  it('the most telling reason wins across browsers', async () => {
    const exec = fakeExec({ 'Google Chrome': 100, Safari: 200 });
    const d = nativeMac.createNativeMacDriver(T, withMarkers({ meet: { mac: { enableManualAccessibility: false } } }), {
      exec, trusted: () => true,
      probe: (pid) => (pid === 100 ? { found: false, why: 'no-call', windows: 1 } : { found: false, why: 'tab-hidden', windows: 1, tab: 'Meet - abc-defg-hij' }),
    });
    await d.poll();
    expect(d.status()).toMatchObject({ why: 'tab-hidden', where: 'Safari' });
  });

  it('a regex character in a browser name cannot reach pgrep unescaped', async () => {
    const r = await nativeMac._internal._pgrepNames(['Brave (Beta)', 'Safari'], (cmd, args, o, cb) => cb(null, `7 Brave (Beta)\n8 Safari\n9 Evil\n`));
    expect(r).toEqual([{ pid: 7, name: 'Brave (Beta)' }, { pid: 8, name: 'Safari' }]);
    let seen = null;
    await nativeMac._internal._pgrepNames(['Brave (Beta)'], (cmd, args, o, cb) => { seen = args[2]; cb(new Error('none')); });
    expect(seen).toBe('Brave \\(Beta\\)');
  });
});

describe('the drivers ship in the packaged app', () => {
  it('lib/**/*.js is in the electron-builder allowlist (so lib/speakerDrivers/ travels)', () => {
    const pkg = JSON.parse(read('package.json'));
    expect(shipsPattern('lib/**/*.js')).toBe(true);
  });
});
