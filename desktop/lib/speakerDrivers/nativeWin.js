'use strict';

/**
 * nativeWin.js — who is on the call, and who is speaking, on Windows, for any
 * app whose meeting UI is embedded Chromium: Zoom, Teams, Slack huddles, and a
 * Chromium-family browser showing Google Meet. Parameterised by a TARGET from
 * targets.js (process image + in-call title + markers key); the walk is the
 * same for all of them.
 *
 * The signed UIA helper (QuickMindUIA.exe, lib/uiaHelper.js) does the reading:
 * its `speakers-watch` command walks the meeting window's accessibility tree
 * on a timer and prints one JSON line per tick, so a meeting costs ONE helper
 * process rather than one exec per second. If that process dies, each poll
 * falls back to the one-shot `speakers` command; if it keeps dying, the driver
 * stays on one-shots for the rest of the meeting.
 *
 * ── THE WINDOW IS FOUND BY PROCESS, NOT BY TITLE ────────────────────────────
 * detectMeetingApp() says 'Zoom' for any window whose title reads like a Zoom
 * call — including a BROWSER tab titled "Zoom Meeting" (Zoom's web client, or
 * a help page). A title regex alone would hand the UIA walk to Chrome. So the
 * target is resolved here from lib/winEnum.js's live window list, filtered on
 * the process image (target.exe) AND the in-call title (target.title), and its
 * hwnd is what the helper receives. No such window ⇒ poll() is null. Fail open.
 *
 * For the Meet target the process IS a browser, and the in-call title (the
 * 3-4-3 meeting code) is what picks the right window: a window's title is its
 * active tab's, so the Meet tab is also the one Chromium exposes in the tree.
 *
 * ── MARKERS ─────────────────────────────────────────────────────────────────
 * Everything app-specific — the speaking regex, the muted regex, the
 * IAccessible2 class of the active-speaker tile — comes from
 * lib/speakerMarkers.js (defaults + <userData>/speaker-markers.json) under the
 * target's markersKey and is passed to the helper as arguments; the exe stays
 * generic. With no class configured the helper walks UIA; with classes it
 * walks MSAA/IAccessible2, which carries the classes and the same names.
 * Should the IA2 walk crash the helper twice (the one failure a vtable slip
 * could produce), classes are dropped for the session and the UIA walk
 * carries on — never the app.
 *
 * ── CHROMIUM BUILDS ITS TREE LAZILY ─────────────────────────────────────────
 * Chromium only constructs its accessibility tree once a UIA client asks; the
 * helper's speakers / speakers-watch / ax-dump paths touch the window's root
 * element first and give the provider a moment to fill in (WakeA11y in
 * QuickMindUIA.cs, the pattern its `tabs` command has always used). A browser
 * tree is also LARGE — a Meet page is thousands of nodes — so the browser
 * target's markers carry tighter walk bounds (see speakerMarkers.js meet.win)
 * and BROWSER_WALK below is the floor applied when the markers leave them out.
 *
 * dump() is the discovery tool: the helper's `ax-dump` returns the window's
 * UIA tree and its IA2 tree (with every `class` attribute) so the real marker
 * can be found by diffing a "someone is speaking" dump against a quiet one.
 */

const parse = require('./parse');
const { TARGETS, markersFor, exeMatches, titleMatches, exeBasename } = require('./targets');

const MAX_SPAWNS = 4;            // watch (re)starts per driver before staying on one-shots
const ONE_SHOT_TIMEOUT_MS = 1400;
const STUCK_MS = 15000;          // a watch that has printed nothing for this long is restarted
const DUMP_TIMEOUT_MS = 8000;
const DUMP_MAX_NODES = 1500;
const DUMP_MAX_DEPTH = 12;
// Speaking-indicator DISCOVERY (lib/speakerDiscovery.js) needs the class
// tokens on each participant's tile, which only the IAccessible2 tree carries
// and which the compact `speakers-watch` line leaves out. So while no class is
// configured, an `ax-dump` one-shot every DISCOVERY_DUMP_MS supplies a sample
// WITH tiles, for at most DISCOVERY_MAX_MS from the start of the meeting or
// until a class is found. The watch keeps running for the ticks in between.
const DISCOVERY_DUMP_MS = 2500;
const DISCOVERY_MAX_MS = 8 * 60 * 1000;

// Walk bounds for a native app window whose markers set none (Zoom's numbers).
const NATIVE_WALK = Object.freeze({ maxNodes: 1500, maxDepth: 12, budgetMs: 600 });
// Walk bounds for a BROWSER window whose markers set none. A Chromium page tree
// is far bigger than an app's meeting window, and breadth-first means the
// budget, not the node cap, is what usually trips: 2500 nodes keeps the walk
// under the budget on a typical machine while covering the tile grid and the
// people panel; 20 levels reaches the tiles (the document sits 4–6 levels
// below the window, Meet's markup nests another ~12) without descending into
// chat/caption subtrees; 700 ms leaves room inside the 800 ms watch tick.
const BROWSER_WALK = Object.freeze({ maxNodes: 2500, maxDepth: 20, budgetMs: 700 });

const _int = (v, dflt) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Math.round(Number(v)) : dflt);

/**
 * The target's meeting window: { hwnd, title, exePath } or null. Process image
 * AND in-call title must match; the largest such window wins (the meeting
 * window beats a floating pop-out with the same title). `cfg.windowTitleRegex`
 * replaces the target's title predicate when set (a localised title).
 */
function findTargetWindow(target, cfg = {}, windows) {
  if (!target) return null;
  let wins = windows;
  if (!wins) {
    try { wins = require('../winEnum').getVisibleWindows() || []; } catch { return null; }
  }
  const titleRe = parse.compileRegex(cfg.windowTitleRegex);
  const titleOk = titleRe ? (t) => titleRe.test(t) : (t) => titleMatches(target, t);
  let best = null;
  for (const w of wins) {
    if (!w || !exeMatches(target, w.exePath)) continue;
    if (!titleOk(String(w.title || ''))) continue;
    const area = (Number(w.width) || 0) * (Number(w.height) || 0);
    if (!best || area > best.area) best = { hwnd: String(w.hwnd), title: w.title, exePath: w.exePath, area };
  }
  return best;
}

/**
 * The positional marker arguments the helper's speakers commands take.
 * `walk` supplies the bounds used when the markers do not set them.
 */
function speakerArgs(cfg = {}, { classes = true, walk = NATIVE_WALK } = {}) {
  const cls = classes ? parse.classTokens(cfg.speakingClasses || []) : [];
  const kinds = Array.isArray(cfg.participantControlTypes) ? cfg.participantControlTypes.filter(Boolean) : [];
  const str = (v) => (typeof v === 'string' && v.trim() ? v : '-');
  return [
    str(cfg.speakingNameRegex),
    str(cfg.mutedNameRegex),
    cls.length ? cls.join(',') : '-',
    str(cfg.participantNameRegex),
    String(_int(cfg.maxNodes, walk.maxNodes)),
    String(_int(cfg.maxDepth, walk.maxDepth)),
    String(_int(cfg.budgetMs, walk.budgetMs)),
    kinds.length ? kinds.join(',') : '-',
  ];
}

/**
 * Run a helper command that exits on its own and collect its parsed JSON
 * lines, stopping it after `timeoutMs`. Resolves to what arrived, always.
 */
function runLines(helper, command, args, timeoutMs) {
  return new Promise((resolve) => {
    const lines = [];
    let done = false;
    let timer = null;
    const finish = () => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      resolve(lines);
    };
    let handle = null;
    try {
      handle = helper.spawnWatch(command, args, {
        onLine: (parsed) => { if (parsed && typeof parsed === 'object') lines.push(parsed); },
        onExit: () => finish(),
      });
    } catch { handle = null; }
    if (!handle) { finish(); return; }
    timer = setTimeout(() => {
      try { handle.stop(); } catch {}
      const grace = setTimeout(finish, 1800);
      if (grace.unref) grace.unref();
    }, timeoutMs);
    if (timer.unref) timer.unref();
  });
}

/**
 * @param {object} target   an entry of targets.js TARGETS (driver 'nativeWin')
 * @param {object} markers  the loaded markers tree (markers[target.markersKey].win is used)
 * @param {{helper?: object, findWindow?: Function, now?: Function}} [deps]
 *        test seams: the uiaHelper module, the window finder, the clock
 */
function createNativeWinDriver(target, markers, deps = {}) {
  if (!target || target.driver !== 'nativeWin') throw new Error('nativeWin: not a Windows UIA target');
  const source = target.source;
  // Own copy: setSpeakingClasses edits it mid-meeting without touching the
  // shared markers tree.
  const cfg = { ...markersFor(target, markers) };
  const helper = deps.helper || require('../uiaHelper');
  const findWindow = deps.findWindow || ((c) => findTargetWindow(target, c));
  const now = deps.now || Date.now;
  const tag = `[speakers:${source}]`;
  const walk = target.browser ? BROWSER_WALK : NATIVE_WALK;

  const intervalMs = _int(cfg.intervalMs, 800);
  const staleMs = _int(cfg.staleMs, 4000);
  let classesConfigured = parse.classTokens(cfg.speakingClasses || []).length > 0;
  const createdAt = now();
  let lastDumpAt = 0;
  let dumpBusy = false;
  let saidNoIa2 = false;
  let lastTiles = null;      // { tiles, at } from the latest discovery dump

  let watch = null;          // { stop, alive } from spawnWatch
  let watchHwnd = null;
  let spawns = 0;
  let crashes = 0;           // watch exits we did not ask for, with a non-zero code
  let ia2Disabled = false;   // classes dropped after repeated helper crashes
  let last = null;           // { sample, at, hwnd }
  let lastLineAt = 0;
  let closed = false;
  // What the last poll could see, for the meeting page's live line
  // (lib/meetingEyes.js) — the same shape nativeMac.js keeps.
  let status = { state: 'looking', why: 'starting', app: target.app };
  const setStatus = (s) => { status = { app: target.app, ...s, at: now() }; };

  const useClasses = () => classesConfigured && !ia2Disabled;
  const args = () => speakerArgs(cfg, { classes: useClasses(), walk });

  function stopWatch() {
    if (watch) { try { watch.stop(); } catch {} }
    watch = null;
    watchHwnd = null;
  }

  function ensureWatch(hwnd) {
    if (watch && watch.alive() && watchHwnd === hwnd) return;
    stopWatch();
    if (spawns >= MAX_SPAWNS) return;   // one-shot fallback from here on
    spawns++;
    const watchArgs = [hwnd, String(intervalMs), ...args()];
    let handle = null;
    const onLine = (parsed) => {
      lastLineAt = now();
      if (!parsed || typeof parsed !== 'object') return;
      if (parsed.error) return;   // no-window / no-tree: the poll decides from the window list
      const sample = parse.sampleFromSpeakersJson(parsed, cfg);
      if (sample) last = { sample, at: now(), hwnd };
    };
    const onExit = ({ code, stopped }) => {
      if (watch === handle) { watch = null; watchHwnd = null; }
      if (stopped || closed) return;
      if (code !== 0 && code != null) crashes++;
      if (crashes >= 2 && classesConfigured && !ia2Disabled) {
        ia2Disabled = true;
        console.warn(`${tag} helper exited abnormally twice with class markers configured — dropping IAccessible2 class matching for this meeting (UIA names only). Check the speakingClasses markers and the helper build.`);
      }
    };
    try { handle = helper.spawnWatch('speakers-watch', watchArgs, { onLine, onExit }); } catch { handle = null; }
    if (!handle) return;
    watch = handle;
    watchHwnd = hwnd;
    lastLineAt = now();
  }

  async function oneShot(hwnd) {
    let out = null;
    try {
      out = await helper.run('speakers', [hwnd, ...args()], { timeout: ONE_SHOT_TIMEOUT_MS, maxBuffer: 1 << 20 });
    } catch { out = null; }
    if (out == null) {
      // A crash here counts like a watch crash: same walk, same IA2 code.
      if (useClasses() && ++crashes >= 2) {
        ia2Disabled = true;
        console.warn(`${tag} one-shot helper failed twice with class markers configured — dropping class matching for this meeting.`);
      }
      return null;
    }
    if (!out) return null;
    let json = null;
    try { json = JSON.parse(out); } catch { return null; }
    return parse.sampleFromSpeakersJson(json, cfg);
  }

  /** The discovery feed: an IA2 dump IN THE BACKGROUND (a dump can take
   *  seconds; poll() must never wait on it), its tiles kept for the next
   *  sample. Only while no class is configured, at most every
   *  DISCOVERY_DUMP_MS, for DISCOVERY_MAX_MS from the start. */
  function kickDiscovery(hwnd) {
    const t = now();
    if (classesConfigured || dumpBusy || closed) return;
    if (t - createdAt >= DISCOVERY_MAX_MS || t - lastDumpAt < DISCOVERY_DUMP_MS) return;
    dumpBusy = true;
    lastDumpAt = t;
    const dumpDepth = target.browser ? Math.max(DUMP_MAX_DEPTH, walk.maxDepth) : DUMP_MAX_DEPTH;
    const dumpNodes = target.browser ? Math.max(DUMP_MAX_NODES, walk.maxNodes) : DUMP_MAX_NODES;
    Promise.resolve()
      .then(() => runLines(helper, 'ax-dump', [hwnd, String(dumpNodes), String(dumpDepth)], DUMP_TIMEOUT_MS))
      .then((lines) => {
        const ia2 = (lines || []).find((l) => l && l.kind === 'ia2' && Array.isArray(l.nodes)) || null;
        if (!ia2) {
          if (!saidNoIa2) { saidNoIa2 = true; console.log(`${tag} no IAccessible2 tree from the helper — the speaking indicator cannot be discovered on this machine`); }
          return;
        }
        const s = parse.sampleFromUiaNodes(ia2.nodes, cfg);   // the IA2 tree alone — its parent indices are its own
        if (s && Array.isArray(s.tiles) && s.tiles.length) lastTiles = { tiles: s.tiles, at: now() };
      })
      .catch(() => {})
      .then(() => { dumpBusy = false; });
  }

  /** A sample with the latest discovery tiles attached while they are fresh. */
  function withTiles(sample) {
    if (!sample || !lastTiles || now() - lastTiles.at > 5000) return sample;
    return { ...sample, tiles: lastTiles.tiles };
  }

  return {
    source,
    target,

    async poll() {
      if (closed) return null;
      let ok = false;
      try { ok = !!helper.available(); } catch { ok = false; }
      if (!ok) { setStatus({ state: 'looking', why: 'unreadable' }); return null; }
      const win = findWindow(cfg);
      if (!win || !win.hwnd) {
        // No in-call window of the target process: fail open. A browser shows
        // the call in its title only while the call's tab is the one in front.
        setStatus({ state: 'looking', why: 'no-call-title', browser: !!target.browser });
        return null;
      }
      const hwnd = String(win.hwnd);
      const where = exeBasename(win.exePath);
      const reading = (sample) => {
        if (sample) setStatus({ state: 'reading', where, kind: 'window', title: win.title || '' });
        return sample;
      };
      ensureWatch(hwnd);
      kickDiscovery(hwnd);
      const t = now();
      if (watch && watch.alive()) {
        if (last && last.hwnd === hwnd && t - last.at <= staleMs) return reading(withTiles(last.sample));
        if (lastLineAt && t - lastLineAt > STUCK_MS) {
          console.warn(`${tag} watch silent for ${t - lastLineAt} ms — restarting it`);
          stopWatch();
        }
        return null;   // alive, but nothing fresh this tick
      }
      const one = await oneShot(hwnd);
      if (!one) setStatus({ state: 'looking', why: 'unreadable', where });
      return reading(withTiles(one));
    },

    async dump() {
      let ok = false;
      try { ok = !!helper.available(); } catch { ok = false; }
      if (!ok) return null;
      const win = findWindow(cfg);
      if (!win || !win.hwnd) return null;
      // A discovery dump wants the whole tree, so a browser target's dump goes
      // as deep as its walk does; the node cap is the dump's own.
      const dumpDepth = target.browser ? Math.max(DUMP_MAX_DEPTH, walk.maxDepth) : DUMP_MAX_DEPTH;
      const dumpNodes = target.browser ? Math.max(DUMP_MAX_NODES, walk.maxNodes) : DUMP_MAX_NODES;
      const lines = await runLines(helper, 'ax-dump',
        [String(win.hwnd), String(_int(cfg.dumpMaxNodes, dumpNodes)), String(_int(cfg.dumpMaxDepth, dumpDepth))],
        DUMP_TIMEOUT_MS);
      const uia = lines.find((l) => l.kind === 'uia' && Array.isArray(l.nodes)) || null;
      const ia2 = lines.find((l) => l.kind === 'ia2' && Array.isArray(l.nodes)) || null;
      if (!uia && !ia2) return null;
      const nodes = [...(uia ? uia.nodes : []), ...(ia2 ? ia2.nodes : [])];
      return {
        source,
        app: target.app,
        hwnd: String(win.hwnd),
        title: (uia || ia2).title || win.title || '',
        exePath: win.exePath || '',
        partial: !!((uia && uia.partial) || (ia2 && ia2.partial)),
        ia2Available: !!ia2,
        counts: { uia: uia ? uia.nodes.length : 0, ia2: ia2 ? ia2.nodes.length : 0 },
        markers: cfg,
        nodes,
        sample: parse.sampleFromUiaNodes(nodes, cfg),
      };
    },

    async close() {
      closed = true;
      stopWatch();
    },

    /** The discovered speaking class: the watch restarts with it as an
     *  argument (the helper then walks the IA2 tree, which carries classes). */
    setSpeakingClasses(list) {
      cfg.speakingClasses = parse.classTokens(Array.isArray(list) ? list : []);
      classesConfigured = cfg.speakingClasses.length > 0;
      ia2Disabled = false;
      crashes = 0;
      if (spawns >= MAX_SPAWNS) spawns = MAX_SPAWNS - 1;   // one more start, for the new arguments
      stopWatch();
      return true;
    },

    /** What the last poll could see (lib/meetingEyes.js). */
    status() { return { ...status }; },

    // Test seams.
    _state() { return { spawns, crashes, ia2Disabled, watching: !!(watch && watch.alive()), last, classesConfigured, speakingClasses: cfg.speakingClasses }; },
  };
}

module.exports = {
  createNativeWinDriver,
  findTargetWindow,
  speakerArgs,
  runLines,
  NATIVE_WALK,
  BROWSER_WALK,
  TARGETS,
};
